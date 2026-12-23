// Build step: checks that every file listed in build.files.json exists and copies the app to dist/.
// AngularJS and ui-router are not in this folder: `makeQaRepo` copies them from npm to vendor/ in the temporary repository,
// so the build needs no network, no install and no variables of the host.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist");
if (!existsSync("vendor")) {
  console.error("vendor/ is missing: build this app from the repository that makeQaRepo creates");
  process.exit(1);
}
cpSync("vendor", "dist/vendor", { recursive: true });
for (const file of JSON.parse(readFileSync("build.files.json", "utf8"))) {
  if (!existsSync(file)) {
    console.error(`build failed: ${file} is listed in build.files.json but does not exist`);
    process.exit(1);
  }
  mkdirSync(dirname(join("dist", file)), { recursive: true });
  cpSync(file, join("dist", file));
}
