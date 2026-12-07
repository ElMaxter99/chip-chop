import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { makeRepo } from "./demoRepo.js";
import { prepareTarget } from "./runner.js";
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
