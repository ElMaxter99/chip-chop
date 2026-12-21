// Public surface of W2 for the v2 composition (src/pipeline-v2.ts). Nothing here runs with `engine: legacy`.
export { GitRuntimeProvider, RuntimeFailureError, type GitRuntimeOptions, type GitRuntimeSession } from "./provider.js";
export { gitSourceTree } from "./git-tree.js";
export { resolveRevision } from "./git.js";
export { recipeCommands } from "./environment.js";
