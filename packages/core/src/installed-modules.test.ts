import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { installScripts, markForOldNpm, modulesMismatches, nativePackages } from "./installed-modules.js";

const root = mkdtempSync(join(tmpdir(), "chipchop-modules-"));
test.after(() => rmSync(root, { recursive: true, force: true }));
const modulesMismatch = (dir: string, branchDir: string): string | undefined => modulesMismatches(dir, branchDir).join("; ") || undefined;
let count = 0;
function folder(files: Record<string, unknown>): string {
  const dir = join(root, String(count++));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), typeof content === "string" ? content : JSON.stringify(content));
  }
  return dir;
}
const pkg = (version: string, dependencies: Record<string, string> = {}, more = {}) => ({ version, dependencies, ...more });
const installed = (more: Record<string, unknown> = {}) => folder({
  "package.json": { dependencies: { a: "^1.0.0", "@pro/icons": "5.0.0", git: "me/git#1" } },
  "node_modules/a/package.json": pkg("1.4.0", { b: "~2.0.0", native: "^1.0.0" }, { optionalDependencies: { native: "^1.0.0" } }),
  "node_modules/a/node_modules/b/package.json": pkg("2.0.3"),
  "node_modules/b/package.json": pkg("3.0.0", { a: "*" }),
  "node_modules/@pro/icons/package.json": pkg("5.0.0"),
  "node_modules/git/package.json": pkg("0.0.1"),
  ...more,
});
const branch = (manifest: object, lock?: object) => folder({ "package.json": manifest, ...(lock ? { "package-lock.json": lock } : {}) });

test("node_modules fits a branch when every range is satisfied, also the nested ones", () => {
  const dir = installed();
  const check = (manifest: object, lock?: object) => modulesMismatch(dir, branch(manifest, lock));
  assert.equal(check({ dependencies: { a: "^1.2.0", "@pro/icons": "5.0.0" }, devDependencies: { b: "3.x" } }), undefined);
  assert.equal(check({ dependencies: { alias: "1" }, optionalDependencies: { alias: "1" } }), undefined);
  assert.match(check({ optionalDependencies: { a: "^2.0.0" } }) ?? "", /a es 1\.4\.0/);
  assert.equal(check({ peerDependencies: { a: "1", gone: "1" }, peerDependenciesMeta: { gone: { optional: true } } }), undefined);
  assert.match(check({ peerDependencies: { gone: "1" } }) ?? "", /falta gone/);
  assert.match(check({ peerDependencies: { a: "2" } }) ?? "", /a es 1\.4\.0/);
  assert.match(check({ dependencies: { a: "^2.0.0" } }) ?? "", /a es 1\.4\.0 y se necesita \^2\.0\.0/);
  assert.match(check({ dependencies: { "@pro/new": "1" } }) ?? "", /falta @pro\/new/);
  assert.match(check({ dependencies: { a: "1" }, workspaces: ["x"] }) ?? "", /workspaces/);
  // The version of a git dependency says nothing: its text must be the one of the project.
  assert.equal(check({ dependencies: { git: "me/git#1" } }), undefined);
  assert.match(check({ dependencies: { git: "me/git#2" } }) ?? "", /git viene de/);
  const broken = installed({ "node_modules/a/node_modules/b/package.json": pkg("2.1.0") });
  assert.match(modulesMismatch(broken, branch({ dependencies: { a: "1" } })) ?? "", /b es 2\.1\.0/);
  assert.match(modulesMismatch(folder({ "package.json": {} }), branch({})) ?? "", /no tiene node_modules/);
});

test("a lockfile asks for the exact versions", () => {
  const dir = installed();
  const manifest = { dependencies: { a: "^1.0.0" } };
  const v1 = (b: string) => branch(manifest, { lockfileVersion: 1, dependencies: { a: { version: "1.4.0", dependencies: { b: { version: b } } }, native: { version: "1.0.0", optional: true } } });
  const v3 = (a: string) => branch(manifest, { lockfileVersion: 3, packages: { "": manifest, "node_modules/a": { version: a }, "node_modules/a/node_modules/b": { version: "2.0.3" } } });
  assert.equal(modulesMismatch(dir, v1("2.0.3")), undefined);
  assert.match(modulesMismatch(dir, v1("2.0.4")) ?? "", /b es 2\.0\.3 y la rama usa 2\.0\.4/);
  assert.equal(modulesMismatch(dir, v3("1.4.0")), undefined);
  assert.match(modulesMismatch(dir, v3("1.5.0")) ?? "", /a es 1\.4\.0/);
});

test("node_modules of another operating system does not fit", () => {
  const other = process.platform === "win32" ? "tool" : "tool.cmd";
  assert.match(modulesMismatch(installed({ [`node_modules/.bin/${other}`]: "" }), branch({})) ?? "", /otro sistema/);
});

test("every difference is reported, not only the first one", () => {
  assert.deepEqual(modulesMismatches(installed(), branch({ dependencies: { a: "2", "@pro/icons": "6.0.0", gone: "1" } })),
    ["a es 1.4.0 y se necesita 2", "@pro/icons es 5.0.0 y se necesita 6.0.0", "falta gone"]);
});

test("install scripts of the project are listed as npm run needs them", () => {
  assert.deepEqual(installScripts(branch({ scripts: { postinstall: "bower install", prepare: "x", build: "x" } })), ["postinstall", "prepare"]);
  assert.deepEqual(installScripts(branch({ scripts: { preinstall: "x", install: "x", postinstall: "x" } })), ["install"]);
  assert.deepEqual(installScripts(branch({ scripts: { preprepare: "x", postprepare: "x" } })), ["preprepare", "postprepare"]);
  assert.deepEqual(installScripts(branch({ scripts: { preprepare: "x", prepare: "x", postprepare: "x" } })), ["prepare"]);
  assert.deepEqual(installScripts(branch({ scripts: { build: "x" } })), []);
});

test("packages with compiled code are found, also nested and scoped", () => {
  const dir = folder({ "node_modules/a/node_modules/sass/binding.gyp": "", "node_modules/@x/y/binding.gyp": "", "node_modules/$(id)/binding.gyp": "", "node_modules/b/package.json": {} });
  assert.deepEqual(nativePackages(dir).sort(), ["@x/y", "sass"]);
});

test("what npm 7 installed is marked so that npm 6 recognizes it", () => {
  const dir = installed({ "node_modules/.package-lock.json": { packages: { "node_modules/a": { integrity: "sha512-x" }, "node_modules/gone": { integrity: "sha512-y" }, "node_modules/../package": { integrity: "z" } } } });
  markForOldNpm(dir);
  const a = JSON.parse(readFileSync(join(dir, "node_modules/a/package.json"), "utf8"));
  assert.equal(a._integrity, "sha512-x");
  assert.equal(a.version, "1.4.0");
  assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))._integrity, undefined);
});
