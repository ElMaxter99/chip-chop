import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Framework } from "./types.js";

export interface FrameworkDetection {
  framework: Framework;
  name: string;
  evidence?: string;
}

const markers: ReadonlyArray<readonly [string, string, Framework]> = [
  ["@angular/core", "Angular", "angular"],
  ["next", "Next.js", "react"],
  ["nuxt", "Nuxt", "other"],
  ["@sveltejs/kit", "SvelteKit", "other"],
  ["@remix-run/react", "Remix", "react"],
  ["astro", "Astro", "other"],
  ["angular", "AngularJS", "angularjs"],
  ["angularjs", "AngularJS", "angularjs"],
  ["angular-route", "AngularJS", "angularjs"],
  ["react", "React", "react"],
  ["vue", "Vue", "other"],
  ["svelte", "Svelte", "other"],
  ["preact", "Preact", "other"],
  ["solid-js", "Solid", "other"],
  ["lit", "Lit", "other"],
  ["@ember/core", "Ember", "other"],
  ["ember-source", "Ember", "other"],
  ["backbone", "Backbone", "other"],
];

export function detectFramework(dir: string): FrameworkDetection {
  if (existsSync(join(dir, "angular.json"))) {
    return { framework: "angular", name: "Angular", evidence: "angular.json" };
  }
  for (const file of ["package.json", "bower.json"]) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, file), "utf8"));
      const deps = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies };
      const match = markers.find(([key]) => Object.hasOwn(deps, key));
      if (match) {
        const [key, name, framework] = match;
        return { framework, name, evidence: `${key} · ${file}` };
      }
    } catch {
      // A missing or unreadable manifest leaves the next detection source available.
    }
  }
  return { framework: "other", name: "Configuración general" };
}
