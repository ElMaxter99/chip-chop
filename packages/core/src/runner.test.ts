import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { makeRepo } from "./demoRepo.js";
import { prepareTarget } from "./runner.js";
import { resolveLegacyRoot } from "./static-server.js";
import type { Config } from "./types.js";

test("the legacy http-server configuration serves both branches without running npx", async () => {
  const app = makeRepo();
  const file = join(app, ".chipchop", "config.yaml");
  const config = parse(readFileSync(file, "utf8")) as Config;
  config.serve = { command: "npx --yes http-server . -p {port} -s", url: "http://localhost:{port}" };
  writeFileSync(file, stringify(config));
  try {
    for (const ref of ["develop", "restyle"]) {
      const logs: string[] = [];
      const target = await prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: false, keepWorktree: false, log: (line) => logs.push(line) });
      try {
        const url = target.baseUrl.replace("localhost", "127.0.0.1");
        assert.ok(logs.some((line) => line.includes("servidor local de Chip Chop")));
        const home = await fetch(url);
        assert.equal(home.status, 200);
        assert.match(await home.text(), /<!doctype html>/i);
        const stylesheet = await fetch(url + "/style.css", { method: "HEAD" });
        assert.match(stylesheet.headers.get("content-type") ?? "", /^text\/css/);
        assert.equal((await fetch(url + "/.git")).status, 404);
        assert.equal((await fetch(url + "/missing.js")).status, 404);
      } finally {
        await target.cleanup();
      }
    }
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test("the legacy root finds index.html built into a nested directory on both branches", async () => {
  const app = makeRepo();
  const file = join(app, ".chipchop", "config.yaml");
  const config = parse(readFileSync(file, "utf8")) as Config;
  config.serve = { command: "npx --yes http-server . -p {port} -s", url: "http://localhost:{port}" };
  config.build = { command: `node -e "const fs = require('node:fs'); fs.mkdirSync('dist/client/browser', {recursive:true}); fs.renameSync('index.html', 'dist/client/browser/index.html'); fs.copyFileSync('style.css', 'dist/client/browser/style.css');"` };
  writeFileSync(file, stringify(config));
  try {
    for (const ref of ["develop", "restyle"]) {
      const logs: string[] = [];
      const target = await prepareTarget({ hostAppDir: app, target: { ref, label: ref }, catalog: "cwd", install: false, keepWorktree: false, log: (line) => logs.push(line) });
      try {
        assert.ok(logs.some((line) => line.includes(`Se encontró index.html en «dist/client/browser» tras compilar ${ref}`)));
        const url = target.baseUrl.replace("localhost", "127.0.0.1");
        assert.match(await (await fetch(url)).text(), /<!doctype html>/i);
        assert.equal((await fetch(url + "/style.css")).status, 200);
      } finally {
        await target.cleanup();
      }
    }
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test("the legacy root names ambiguous outputs and ignores dependency indexes", async () => {
  const app = makeRepo();
  try {
    rmSync(join(app, "index.html"));
    for (const dir of ["dist/node_modules/sample", "src"]) {
      mkdirSync(join(app, dir), { recursive: true });
      writeFileSync(join(app, dir, "index.html"), "<!doctype html>");
    }
    await assert.rejects(resolveLegacyRoot(app), /No se encontró index.html.*serve.staticDir/);
    for (const dir of ["dist/browser", "www"]) {
      mkdirSync(join(app, dir), { recursive: true });
      writeFileSync(join(app, dir, "index.html"), "<!doctype html>");
    }
    await assert.rejects(resolveLegacyRoot(app), /dist\/browser, www.*serve.staticDir/);
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});
