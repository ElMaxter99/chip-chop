# Reconducción · mapa de workstreams e integración

Complementa el [plan](../REORIENTATION_PLAN.md) y el [ADR 0001](../adr/0001-reorientation-contracts.md). Aquí está qué archivos son de cada agente, qué contrato implementa o consume, con qué dobles trabaja mientras sus vecinos no existen y qué prueba de conformidad tiene que pasar.

## 1. Reglas comunes

1. **Contratos congelados.** `packages/core/src/contracts/**` y `packages/schemas/contracts/**` son de W0 (integrador). Si un workstream necesita un cambio, abre una PR pequeña solo con el cambio de contrato (ADR si es MAJOR) antes de su PR de implementación. No se duplican tipos: se importan de `contracts/index.ts`.
2. **Ramas.** `reorientation/wN-<tema>` desde `reorientation/integration`; PR contra `reorientation/integration`, vinculada a la FR #12. Nadie empuja a `main` ni fusiona su propia PR.
3. **Cada PR:** su suite de conformidad en verde, `npm run validate:schemas`, `npm run typecheck`, `npm test`, `npm run test:scripts`, `npm run docs:check` y, si toca captura o servidor, `npm run test:e2e --workspace chip-chop`. Entrada en `changelog/unreleased/` si toca `packages/core/src`.
4. **Formato de entrega** (plan §6): ID Wn, objetivo, ficheros, contrato usado, cambios, comandos y resultados, riesgos y limitaciones, siguiente dependencia.
5. **Sin IA en la ruta principal**, sin red real, sin datos reales en fixtures, sin escribir en el checkout del usuario.
6. **Validar lo que entra:** todo lo que se lee de disco o llega de la IA pasa por `assertContract(kind, data)`.

## 2. Superficie compartida (W0)

| Archivo | Contenido |
|---|---|
| `contracts/common.ts` | Ids, `Measurement`, `Diagnostic`, `ArtifactRef`, `ViewportSpec`, `LocatorHint` |
| `contracts/ids.ts` | `canonicalJson`, `contentHash`, `routeId`, `stateId`, `transitionId`, `evidenceId`, `unknownId`, `fixtureHashes`, `snapshotKey`, `buildFingerprint`, `resolutionCacheKey`… |
| `contracts/storage.ts` | `storageLayout(projectDir)`, `V2_GITIGNORE_LINES` |
| `contracts/validate.ts` | `validateContract`, `assertContract`, `validateRef` |
| `contracts/pipeline.ts` | `resolveEngineMode`, `PipelineEvent`, `V2Command` |
| `contracts/testing/fixtures.ts` | App sintética «Agenda» en dos commits (`BASE_COMMIT`, `HEAD_COMMIT`: añade `/settings` y cambia CSS) |
| `contracts/testing/fakes.ts` | `memoryTree`, `FakeRuntimeProvider`, `StaticMockEngine`, `InMemorySnapshotStore`, `FakeResolver`, `ScriptedExplorer`, `IdOnlyComparator` |
| `contracts/testing/conformance.ts` | `adapterConformance`, `mockEngineConformance`, `snapshotStoreConformance`, `comparatorConformance` |
| `metrics/recorder.ts` | `createMetricsRecorder`, `usageFromLegacy`, `appendRunMetrics` |

Uso desde un test de un workstream:

```ts
import { adapterConformance } from "../contracts/testing/conformance.js";
import { memoryTree } from "../contracts/testing/fakes.js";
import { AngularJsAdapter } from "./angularjs-adapter.js";

adapterConformance(() => new AngularJsAdapter(), [
  { name: "nested ui-router", tree: memoryTree("aaaa…", { "app/routes.js": "…" }) },
]);
```

## 3. Mapa de responsabilidades

Las rutas son propuestas: cada agente crea su carpeta y no toca las de otro sin coordinarlo.

| WS | Implementa (puerto) | Consume | Archivos propios | Conformidad | Mientras tanto usa |
|---|---|---|---|---|---|
| **W1** AngularJS | `FrameworkAdapter` (`id: "angularjs"`), `detectRecipe` | `SourceTree`, `Unknown`, ids | `src/adapters/angularjs/**`, `src/adapters/registry.ts`, fixtures de código en `examples/fixtures/angularjs-*` | `adapterConformance` | `memoryTree` |
| **W2** Ejecución | `RuntimeProvider`, `SourceTree` sobre git (worktree o `git show`) | `ProjectRevision`, `BuildRecipe`, `ExecutionConsent`, `buildFingerprint`, `storageLayout().cache` | `src/runtime/**` (reutiliza `runner.ts`, `runtime.ts`, `static-server.ts`, `process-tree.ts`) | pruebas propias de ciclo de vida (cancelar, limpiar, no escribir en el checkout) | `sampleRevision`, `sampleRecipe` |
| **W3** Demo y mocks | `MockEngine` (`capabilities.stateful: true`), `MockSession.attach` sobre Playwright | `FixtureSet`, `NetworkPolicy`, `Unknown` (`missing-fixture`), `RuntimeSessionInfo.baseUrl` | `src/mocks/**`, `src/demo/**` (reutiliza `mocks.ts`, `urlMatch.ts`); fixtures en `.chipchop/fixtures/` | `mockEngineConformance` (incluida la parte stateful) | `FakeRuntimeProvider`, `sampleFixtureSet` |
| **W4** Exploración | `Explorer`, escribe con `ArtifactSink` | `RuntimeSessionInfo`, `MockSession`, `AppInventory`, `ExplorationLimits`, `stateId`, `transitionId` | `src/explorer/**` (reutiliza `capture.ts`, `angularjs.ts`) | pruebas propias sobre la demo AngularJS: página + modal + tab + CRUD sin IA | `FakeRuntimeProvider`, `StaticMockEngine`, `sampleInventory`, `InMemorySnapshotStore().begin().artifacts` |
| **W5** Snapshots y comparación | `SnapshotStore` (disco, `storageLayout().snapshots`), `SnapshotComparator`, `ReportRenderer` | `RevisionSnapshot`, `ComparisonReport`, `snapshotKey`, aliases | `src/snapshots/**`, `src/compare-v2/**` (reutiliza `imagediff.ts`, `render.ts`) | `snapshotStoreConformance`, `comparatorConformance` | `sampleSnapshot(BASE/HEAD)`, `IdOnlyComparator` como referencia |
| **W6** IA puntual | `UnknownResolver` por proveedor, cola y caché de incógnitas | `Unknown`, `ResolutionTask`, `ResolutionBudget`, `AiConsent`, `mayAttempt`, `resolutionCacheKey`, `usageFromLegacy` | `src/resolver/**` (extrae de `ai.ts`, reutiliza `aiUsage.ts`, `aiInfo.ts`) | pruebas con `FakeResolver`: 0 llamadas en ruta feliz, caché, límite y cancelación | `sampleUnknown`, `FakeResolver` |
| **W7** Producto, UX, CLI | comandos `V2Command`, endpoints del servidor, vistas Demo/Vistas/Flujos/Comparación | `PipelineEvent`, `resolveEngineMode`, todos los contratos de lectura | `src/cli.ts` y `src/server.ts` (solo rutas nuevas, bajo `engine: v2`), `ui/**`, docs de usuario | e2e de UI y CLI | `sampleSnapshot`, `sampleComparison`, `IdOnlyComparator`, `ScriptedExplorer` |
| **W8** QA | matriz de fixtures, benchmark, gates | `RunMetrics`, `Coverage`, todas las suites | `examples/fixtures/**`, `scripts/reorientation-baseline.mjs` y sucesores, `docs/reorientation/BASELINE.md` | todas | todo |
| **W9** Otros frameworks | `FrameworkAdapter` para `angular`, `react`, `generic` | lo mismo que W1 | `src/adapters/<framework>/**` | `adapterConformance` | `memoryTree` |

### Archivos compartidos con dueño único

| Archivo | Dueño | Los demás |
|---|---|---|
| `contracts/**`, `packages/schemas/contracts/**`, `metrics/recorder.ts` | W0 | PR de contrato aparte |
| `src/pipeline.ts` (composición legacy) y nueva composición v2 `src/pipeline-v2.ts` | W0 / integrador | exponen funciones; no editan la composición |
| `src/types.ts`, `config.schema.json` | W0 | cambios aditivos por PR propia |
| `src/cli.ts`, `src/server.ts`, `ui/**` | W7 | otros añaden funciones que W7 llama |
| `.github/workflows/**` | W8 con el mantenedor | — |

## 4. Instrucciones de integración por workstream

**W1.** Implementa `FrameworkAdapter` en `src/adapters/angularjs/`. Lee solo a través de `SourceTree` (así funciona en cualquier commit sin checkout). Calcula ids con `routeId`, `componentId`, `actionId`, `serviceId`, `serviceCallId`, `evidenceId` y `unknownId`; no inventes otros. Todo patrón no resuelto produce una `Unknown` (`producer: "w1:angularjs"`) y un `Diagnostic`, nunca una excepción. Para la incrementalidad usa `AnalyzeInput.previous.fileHashes`. Guarda en `storageLayout(dir).cache.inventory(commit, id, version)`. Registra el adaptador en `src/adapters/registry.ts` (lo creas tú; el integrador lo conecta). Mueve la detección de `detectFramework` a `detect()` sin borrar la función legacy.

**W2.** Implementa `RuntimeProvider` en `src/runtime/` reutilizando `prepareTarget` y compañía. Resuelve el SHA antes de nada, trabaja en `storageLayout(dir).cache.worktrees`, no escribe en el checkout del usuario y exige `ExecutionConsent` con `recipeHash` igual al de la receta. Cada fase se mide con `createMetricsRecorder().phase(...)` y aparece en `RuntimeSessionInfo.phases`. Los logs de `RuntimeFailure.logTail` se redactan (sin variables de entorno ni tokens). Expón también una `SourceTree` sobre git para W1. Desde contratos 1.1.0: rellena `RuntimeSessionInfo.isolation`, recibe el permiso de ejecutar sin aislar en `RuntimeRequest.unisolatedConsent` (no en opciones del constructor), falla con `isolation-unavailable` cuando no puede aislar sin ese permiso e implementa `RuntimeSession.staticFiles(candidates?)`.

**W3.** Implementa `MockEngine` en `src/mocks/` con `capabilities.stateful = true` y pasa `mockEngineConformance` entero. `attach(context)` instala la intercepción de Playwright y aplica `NetworkPolicy` (`DEFAULT_NETWORK_POLICY` por defecto). Una petición sin handler devuelve `blocked/missing-mock` con una `Unknown` (`category: "missing-fixture"`, `producer: "w3:mocks"`). Los mocks legacy (`.chipchop/mocks/*.mock.json`) se convierten en `MockHandler` con `origin: "manual"`; no se borran. La demo interactiva conserva los eventos originales de la app.

**W4.** Implementa `Explorer` en `src/explorer/`. Ids de estado con `stateId({ routeId, kind, variant, parentId })` y de transición con `transitionId(from, action)`; nunca con texto visible. Escribe artefactos solo con `input.artifacts.put(...)` usando rutas `states/<stateId>/<viewport>.{png,aria.yml,dom.html,requests.json,console.json}`. Respeta `ExplorationLimits` (las acciones `destructive` solo si están en `allowlist`). Un login, una redirección o una pantalla en blanco no producen estados `verified`. Emite `PipelineEvent` por `onEvent`. Para los recursos que la app pide por XHR (plantillas, traducciones) usa `session.staticFiles()` del contrato y `demoNetworkPolicy({ staticFiles })` de W3; nunca métodos de la clase de W2 ni comodines por extensión.

**W5.** Implementa `SnapshotStore` en disco según `storageLayout().snapshots` con publicación atómica (staging + rename, manifiesto al final) y pasa `snapshotStoreConformance`. Implementa `SnapshotComparator` reutilizando `imagediff.ts` y pasa `comparatorConformance` (reglas de ausencia y comparabilidad). Los informes v2 van a `storageLayout().comparisons.dir(id)`; `reports/` sigue siendo del legacy. Lee aliases de `.chipchop/aliases.yaml`.

**W6.** Implementa un `UnknownResolver` por proveedor existente (Claude, Copilot, Codex) en `src/resolver/`, sin herramientas ni acceso al repositorio. Antes de llamar: `mayAttempt(unknown)`, caché por `resolutionCacheKey` y `AiConsent`. La respuesta se valida con `validateRef(task.expectedSchema, output)` y como máximo `budget.maxRepairs` reparaciones. Contabiliza con `usageFromLegacy`. Declara `capabilities` con lo que el CLI realmente informa.

**W7.** Añade los comandos `analyze`, `demo`, `discover`, `snapshot` y `compare` (tipos `V2Command`) solo cuando `resolveEngineMode(config) === "v2"`; los comandos legacy no cambian. La interfaz consume `PipelineEvent` y lee snapshots e informes validados con `assertContract`. Mientras W2–W6 no existan, construye las pantallas con los fixtures y `IdOnlyComparator`. Muestra `RuntimeSessionInfo.isolation` (si falta o es `unisolated`, la sesión no está aislada) y pide `UnisolatedConsent` aparte, tras avisar, solo cuando el fallo sea `isolation-unavailable`.

**W8.** Mantiene la matriz de fixtures y el benchmark. Toda medición se guarda como `RunMetrics` (`appendRunMetrics(storageLayout(dir).metrics.runs, …)`). Compara contra el [baseline](BASELINE.md); no fija objetivos de ahorro sin medir.

**W9.** Igual que W1 con otro `id` de adaptador. No empieza hasta que W8 apruebe el MVP AngularJS.

## 5. Orden de integración

1. Esta PR (W0) se aprueba y se fusiona en `reorientation/integration`.
2. Ola 1 en paralelo: W1, W2, W3, W6 (contra dobles); W4, W5, W7 contra fixtures.
3. Puente de recursos estáticos (contratos 1.1.0): con `serve: command`, `pipeline-v2` pasa a `session.staticFiles(candidates)` las plantillas del inventario de W1 (`InventoryComponent.templateFile`, convertidas a ruta URL) más las rutas que una persona haya configurado, y entrega el resultado a `demoNetworkPolicy({ staticFiles })`. Si no hay candidatas confirmadas, esas peticiones siguen bloqueadas y se registran como incógnitas. W8 lo cubre con una app AngularJS con `templateUrl` servida por comando.
4. El integrador crea `src/pipeline-v2.ts`, que compone W2 → W1 → W3 → W4 → W5 detrás de `engine: v2`, empezando por la prueba «target flow over the doubles» de `contracts.test.ts` y sustituyendo cada doble por su implementación real cuando se fusione. Estado: hecho con W1, W2, W3 y W5 reales; el explorador es un puerto (`V2Ports.explorer`) y, hasta que W4 se fusione, `captureRevision` falla con `no-explorer` salvo que se inyecte uno (las pruebas usan el doble de W8). API acordada con W7, sin callbacks de permiso:
   - `prepareRevision({ projectDir, ref, scenario?, recipe?, passthrough? })`: resuelve el SHA, analiza con W1 y pone al día el escenario (W3). No ejecuta nada del proyecto. Devuelve `commands` y `revision.buildRecipeHash` para pedir el `ExecutionConsent` (`executionConsentFor`). La receta sale de: argumento > `config.yaml` (`recipeFromConfig`, con `branchOverrides`) > detección de W1.
   - `openRevisionDemo({ prepared, consent, unisolatedConsent?, fixtures? })`: app original con backend simulado (`DemoSession` de W3); `close()` cierra el navegador y la sesión de W2.
   - `captureRevision({ prepared, consent?, unisolatedConsent?, fixtures?, reuse?, limits?, seedFlows? })`: con `reuse` y un snapshot completo de la misma clave no ejecuta ni pide permiso; si hay que ejecutar sin `consent`, falla con `RuntimeFailureError` `consent-missing`. Los fallos de W2 salen tal cual (`isolation-unavailable` incluido: se pide `UnisolatedConsent` aparte y se repite con el mismo `recipeHash`).
   - `compareRevisions({ base, head, formats? })`: captura cada lado (reutilizando) y publica el informe con `compareSnapshots` de W5.
   - La IA no pasa por aquí (`aiCalls` medido = 0): W7 lanza W6 cuando la persona lo pide y vuelve con `fixtures` (p. ej. `withHandler`).
5. W6 y W7 se integran con dobles y se validan de extremo a extremo al final.
6. W8 valida en CI y con la app real; solo entonces se plantea cambiar el valor por defecto de `engine`.

## 6. Decisiones pendientes

Ninguna bloquea el arranque de W1–W8. Recomendación entre paréntesis.

1. **App AngularJS real de referencia** y su receta y escenarios autorizados (la aporta el propietario en local; W8 la prueba sin subir código).
2. **Parser de JS/HTML para W1** (W1 lo propone en su PR; criterio: sin dependencias nativas y tolerante a errores; candidatos `acorn` + `acorn-loose` y `parse5`).
3. **Aislamiento y egress del build (W2)**: el install necesita red para descargar paquetes; no se puede afirmar «offline». (Permitir red solo en `install`, con consentimiento, y denegarla en `serve` y captura.)
4. **Formato de `aliases.yaml`** (W5 lo propone; contrato mínimo: mapa `baseStateId → headStateId` y `routePattern → routePattern`).
5. **Umbral de cobertura y latencia objetivo**: se decide tras medir con la app real; no hay cifras todavía.
6. **Migración del catálogo manual legacy** (`states.yaml`, `flows/`) a `RecordedFlow` y `FixtureSet` (W3/W4 la proponen; el legacy no se borra).
7. **`layout.json`**: lo escribe el primer módulo v2 que cree carpetas; si en el futuro cambia `STORAGE_LAYOUT_VERSION`, la migración la hace el integrador.
