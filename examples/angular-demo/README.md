# Angular demo

A small Angular app ("Taller", a bike repair shop) used to test the v2 engine end to end: standalone components, signals and the new control flow: pages loaded with `loadComponent`, a guard, a service over `HttpClient`, an interceptor and a dialog with outputs.

| Folder | What it is |
| --- | --- |
| `base/` | the app (`main`) and its simulated data, in `.chipchop/fixtures/` |
| `feature/` | goes on top of `base/`: a new page (`/customers`), saving goes back to the list, and a style tweak |

The test is `packages/core/src/qa/angular.e2e.ts`; it builds a temporary git repo from these folders (`makeSpaRepo` in
`packages/core/src/qa/spa.ts`), installs and builds each revision, captures both, compares them and opens the demo.

```bash
npm run test:e2e --workspace chip-chop   # needs Chromium (npx playwright install chromium) and the npm registry
```

Without the registry the test is skipped locally and fails in CI (`CI=true`). What the engine reads from Angular:
[docs/reorientation/W9-FRAMEWORKS.md](../../docs/reorientation/W9-FRAMEWORKS.md).
