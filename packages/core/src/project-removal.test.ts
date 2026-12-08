import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chipDir, projectDataDir, removeProjectData } from "./paths.js";

test("removing one project clears its local and global data and preserves shared files", async () => {
  const root = mkdtempSync(join(tmpdir(), "chipchop-remove-"));
  const previous = process.env.CHIPCHOP_HOME;
  const project = join(root, "first");
  const other = join(root, "second");
  const global = join(root, "settings");
  process.env.CHIPCHOP_HOME = global;
  try {
    for (const dir of [project, other]) {
      mkdirSync(chipDir(dir), { recursive: true });
      mkdirSync(projectDataDir(dir), { recursive: true });
      writeFileSync(join(dir, "index.html"), "code");
      writeFileSync(join(projectDataDir(dir), "base"), "develop");
    }
    const shared = join(global, "ai.yaml");
    writeFileSync(shared, "stages: {}");
    await removeProjectData(project);
    assert.ok(!existsSync(chipDir(project)) && !existsSync(projectDataDir(project)));
    assert.ok(existsSync(join(project, "index.html")));
    assert.ok(existsSync(chipDir(other)) && existsSync(projectDataDir(other)) && existsSync(shared));

    rmSync(chipDir(other), { recursive: true });
    await removeProjectData(other);
    await removeProjectData(other);
    assert.ok(!existsSync(projectDataDir(other)));
    assert.ok(existsSync(join(other, "index.html")) && existsSync(shared));

    process.env.CHIPCHOP_HOME = chipDir(other);
    mkdirSync(chipDir(other), { recursive: true });
    writeFileSync(join(chipDir(other), "ai.yaml"), "stages: {}");
    await assert.rejects(removeProjectData(other), /ajustes globales/);
    assert.ok(existsSync(join(chipDir(other), "ai.yaml")));
  } finally {
    if (previous === undefined) delete process.env.CHIPCHOP_HOME;
    else process.env.CHIPCHOP_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
