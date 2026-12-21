// Build step: checks that every file listed in build.files.json exists and copies the app to dist/.
// AngularJS and ui-router come from npm: ./node_modules first, then NODE_PATH.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";

const roots = [resolve("node_modules"), ...(process.env.NODE_PATH ?? "").split(delimiter).filter(Boolean)];
const vendor = ["angular/angular.min.js", "@uirouter/angularjs/release/angular-ui-router.min.js"];

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist/vendor", { recursive: true });
for (const file of vendor) {
  const root = roots.find((r) => existsSync(join(r, file)));
  if (!root) {
    console.error(`${file} not found in: ${roots.join(", ")}`);
    process.exit(1);
  }
  cpSync(join(root, file), join("dist/vendor", file.split("/").at(-1)));
}
for (const file of JSON.parse(readFileSync("build.files.json", "utf8"))) {
  if (!existsSync(file)) {
    console.error(`build failed: ${file} is listed in build.files.json but does not exist`);
    process.exit(1);
  }
  mkdirSync(dirname(join("dist", file)), { recursive: true });
  cpSync(file, join("dist", file));
}
// Lets the QA suite cancel a build that is still running. Never set in a normal build.
if (process.env.QA_BUILD_HANG === "1") {
  console.log("build waiting");
  setInterval(() => {}, 1000);
}
