import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { downloadNode, pickRelease } from "./node-download.js";

const releases = [
  { version: "v24.1.0", files: [], lts: false as const }, { version: "v22.2.0", files: [], lts: "Jod" }, { version: "v14.21.3", files: [], lts: "Fermium" }, { version: "v14.2.0", files: [], lts: false as const }, { version: "v1.4.0", files: [], lts: false as const },
];

test("node: a version, a part of it or a name gives its newest release", () => {
  const pick = (wanted: string) => pickRelease(releases, wanted)?.version;
  assert.deepEqual(["14", "v14.21.3", "14.2", "1", "lts/fermium", "lts/*", "node", "99", "; rm -rf"].map(pick), ["v14.21.3", "v14.21.3", "v14.2.0", "v1.4.0", "v14.21.3", "v22.2.0", "v24.1.0", undefined, undefined]);
});

const unix = process.platform === "linux" || process.platform === "darwin";
const arch = process.arch === "arm" ? "armv7l" : process.arch;
const name = `node-v14.21.3-${process.platform}-${arch}`;

/** nodejs.org with one release, whose `node` only says its name. */
function mirror(t: TestContext, sum?: string): { dir: string; asked: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "chipchop-node-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = join(dir, "files");
  mkdirSync(join(files, name, "bin"), { recursive: true });
  writeFileSync(join(files, name, "bin", "node"), "node 14");
  execFileSync("tar", ["-czf", join(files, "a.tar.gz"), "-C", files, name]);
  const archive = readFileSync(join(files, "a.tar.gz"));
  const app = join(dir, "app");
  mkdirSync(app);
  execFileSync("git", ["init", "-q", app]);
  const asked: string[] = [];
  const known: Record<string, string | Buffer> = {
    "/dist/index.json": JSON.stringify([{ version: "v14.21.3", lts: "Fermium", files: [`linux-${arch}`, `osx-${arch}-tar`] }]),
    [`/dist/v14.21.3/${name}.tar.gz`]: archive,
    "/dist/v14.21.3/SHASUMS256.txt": `${sum ?? createHash("sha256").update(archive).digest("hex")}  ${name}.tar.gz\n`,
  };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    asked.push(url);
    const body = known[new URL(url).pathname];
    return new Response(body === undefined ? null : (body as BodyInit), { status: body === undefined ? 404 : 200 });
  });
  return { dir: app, asked };
}

test("node: a version that is missing is downloaded once, inside the generated folder of the project", { skip: !unix }, async (t) => {
  const { dir, asked } = mirror(t);
  const lines: string[] = [];
  const signal = new AbortController().signal;
  const both = await Promise.all([downloadNode(dir, "14", (l) => lines.push(l), signal), downloadNode(dir, "14", (l) => lines.push(l), signal)]);
  assert.equal(both[0], join(dir, ".chipchop", "cache", "node", name, "bin"));
  assert.equal(both[1], both[0]);
  assert.equal(readFileSync(join(both[0]!, "node"), "utf8"), "node 14");
  assert.match(lines[0]!, /Node 14 .*v14\.21\.3 de nodejs\.org/);
  assert.ok(asked.every((url) => url.startsWith("https://nodejs.org/dist/")));
  const before = asked.length;
  assert.equal(await downloadNode(dir, "14", () => undefined, signal), both[0]);
  assert.equal(asked.length, before, "the second time nothing is asked");
  assert.equal(await downloadNode(dir, "99", () => undefined, signal), undefined);
  assert.deepEqual(readdirSync(join(dir, ".chipchop", "cache", "node")).sort(), ["index.json", name]);
});

test("node: a file that is not the published one is not used", { skip: !unix }, async (t) => {
  const { dir } = mirror(t, "0".repeat(64));
  await assert.rejects(downloadNode(dir, "14", () => undefined, new AbortController().signal), /no coincide con la suma/);
  assert.equal(existsSync(join(dir, ".chipchop", "cache", "node", name)), false);
});
