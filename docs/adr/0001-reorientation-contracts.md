# ADR 0001 · Contratos de la reconducción (W0)

- **Estado:** propuesto (pendiente de aprobación del mantenedor en la PR de W0).
- **Fecha:** 2026-12-21.
- **Contexto:** [plan de reconducción](../REORIENTATION_PLAN.md) (PR #13) y FR #12.
- **Ámbito:** congela las interfaces, esquemas, identificadores y almacenamiento que usarán W1 a W9. No implementa analizadores, motor de mocks, exploración ni interfaz.

## 1. Contexto

ChipChop 0.4.x funciona así: la IA lee el repositorio y escribe `.chipchop/` (estados, flujos, mocks); el motor valida, captura dos ramas y compara. El plan cambia el orden: el código y la app ejecutada son la fuente de verdad, la IA solo resuelve incógnitas concretas. Para que nueve agentes trabajen a la vez hace falta un contrato único antes de escribir código; si no, cada uno inventa sus tipos y la integración no cuadra.

## 2. Decisiones

### D1. Dónde viven los contratos

| Qué | Dónde | Por qué |
|---|---|---|
| Tipos TypeScript y puertos (interfaces) | `packages/core/src/contracts/*.ts` | Mismo paquete que el motor: no cambia el empaquetado de npm, Electron ni el CI. Sin dependencias nuevas. |
| Esquemas JSON (draft 2020-12) | `packages/schemas/contracts/v1/*.schema.json` | Junto a los esquemas existentes; `sync-assets` los copia a `assets/schemas/contracts/v1`. |
| Fixtures, dobles y suites de conformidad | `packages/core/src/contracts/testing/` | Compilados con el núcleo; ningún módulo de producción los importa. |
| Medición | `packages/core/src/metrics/recorder.ts` | Implementación pequeña y compartida (legacy y v2) del contrato `RunMetrics`. |

`contracts/` solo contiene tipos y funciones puras que todos deben calcular igual (ids, hashes, rutas de almacenamiento, reglas, validación). Ninguna implementación de un workstream vive ahí. La superficie pública es `contracts/index.ts`; desde fuera del núcleo, `import { contracts } from "chip-chop"`.

Los esquemas son la fuente de verdad del formato serializado; los tipos lo reflejan. La coherencia se prueba ejecutando: los fixtures tipados (comprobación de compilación) se validan contra los esquemas (comprobación en ejecución) en `contracts.test.ts`.

### D2. Contratos de la sección 4 del plan

| Plan | Tipo | Esquema | Archivo |
|---|---|---|---|
| `ProjectRevision` | `ProjectRevision`, `BuildRecipe` | `revision` (`$defs/buildRecipe`) | `revision.ts` |
| `Evidence` | `Evidence` | `common#/$defs/evidence` | `evidence.ts` |
| `AppInventory` | `AppInventory` y sus rutas, componentes, acciones, servicios y relaciones | `inventory` | `inventory.ts` |
| `FixtureSet` | `FixtureSet`, `MockHandler`, `MockDecision` | `fixture-set` | `mocks.ts` |
| `ObservedState` / `ObservedTransition` | idem + `Coverage`, `ExplorationLimits` | `snapshot#/$defs/state`, `…/transition` | `exploration.ts` |
| `Unknown` | `Unknown`, `ResolutionTask`, `ResolutionOutcome` | `unknown` | `unknowns.ts` |
| `RevisionSnapshot` | `RevisionSnapshot`, `SnapshotKey`, `CaptureEnvironment` | `snapshot` | `snapshot.ts` |
| `ComparisonReport` | `ComparisonReport` | `comparison` | `comparison.ts` |
| Métricas (W0/W8) | `RunMetrics`, `PhaseTiming`, `Measurement` | `run-metrics` | `metrics.ts` |
| Sesiones, red y consentimiento | `RuntimeSession`, `NetworkPolicy`, `*Consent` | (no se persisten) | `session.ts` |

Puertos que implementa cada workstream: `FrameworkAdapter` + `SourceTree` (W1, W9), `RuntimeProvider` (W2), `MockEngine`/`MockSession` (W3), `Explorer` + `ArtifactSink` (W4), `SnapshotStore`, `SnapshotComparator`, `ReportRenderer` (W5), `UnknownResolver` (W6). W7 consume `PipelineEvent` y los comandos `V2Command`.

### D3. Identificadores deterministas

Todos los ids se calculan con las funciones de `contracts/ids.ts` y tienen la forma `<prefijo>_<16 hex>` (sha256 del JSON canónico de sus partes):

| Id | Partes | Lo que **no** entra |
|---|---|---|
| `repo_` | commit raíz del repositorio | ruta local, nombre de carpeta |
| `rt_` | patrón de ruta normalizado (`/contacts/:id`; `{id}`, `<id>`, `#!` se normalizan; `:id?` opcional se conserva y no es igual a `:id`) | nombre del estado, texto |
| `cp_`, `ac_`, `sv_`, `sc_` | tipo + archivo + símbolo; acción = componente + evento + handler + mejor localizador | número de línea |
| `st_` | ruta + tipo + variante semántica + estado padre | título, texto visible, CSS |
| `tr_` | estado origen + acción canónica (localizador; en `fill`, `select` y `press`, también el valor) | resultado |
| `ev_` | origen, tipo, commit, archivo, rango, símbolo, traza, acción, artefacto | confianza, nota |
| `uk_` | categoría + fragmentos (archivo, línea, hash), sin orden | quién la levanta |

Cambiar cómo se calcula un id es un cambio MAJOR (los snapshots guardados dejan de casar): se añade una función nueva en lugar de cambiar la existente. Los renombrados se resuelven con alias explícitos (`.chipchop/aliases.yaml`), nunca adivinando por texto.

### D4. Hashes, caché y reutilización

- `contentHash` = `sha256:` + hex sobre JSON canónico (claves ordenadas, sin `undefined`).
- `FixtureSet.contractHash` = lo que la app puede pedir (matches + contratos, sin orden). `fixtureHash` = lo que responde el backend simulado. Se reutiliza por hash, nunca por nombre de rama.
- `buildFingerprint` = commit + receta + lockfile + versiones de Node y gestor. W2 solo reutiliza builds correctos.
- `SnapshotKey` = commit + `scenarioHash` + `captureHash` (navegador y versión, SO, viewports, locale, zona horaria, hora fija, seed, config de captura, receta). El `ref` no forma parte de ninguna clave.
- Caché de resoluciones (W6): `resolutionCacheKey(categoría, contextHash, esquema, proveedor, modelo)`.
- Invalidación conservadora: si W5 no tiene un mapa fiable de qué estados dependen de un cambio global (CSS o dependencias), recaptura los estados afectados en lugar de reutilizarlos.

### D5. Almacenamiento (migración no destructiva)

Calculado por `storageLayout(projectDir)` (`contracts/storage.ts`, sin E/S):

```
.chipchop/
  config.yaml  ai.yaml  states.yaml  flows/  mocks/      ← existentes, se conservan y se versionan
  fixtures/<escenario>.fixtures.json                       ← nuevo, versionado: FixtureSet manuales
  aliases.yaml                                             ← nuevo, versionado: renombrados explícitos
  runs/  reports/  ai-usage.jsonl  ai-cache.json           ← legacy, ignorados (sin cambios)
  layout.json                                              ← nuevo, ignorado: { "storageLayoutVersion": 1 }
  cache/inventory/<commit>/<adapter>@<versión>.json        ← nuevo, ignorado
  cache/builds/<fingerprint16>/   cache/worktrees/
  cache/unknowns.jsonl   cache/resolutions/<clave16>.json
  snapshots/<commit>/<scenario16>/<capture16>/manifest.json + artefactos
  snapshots/.staging/<id>/                                 ← escritura atómica
  comparisons/<id>/                                        ← informes v2 (los legacy siguen en reports/)
  metrics/runs.jsonl                                       ← RunMetrics de cada ejecución
```

- Las carpetas se nombran con los 16 primeros hex del hash; el hash completo va en el manifiesto.
- Los segmentos se validan (sin `..`, solo `[A-Za-z0-9._@-]`, commits de 40/64 hex).
- Publicación atómica: se escribe en `.staging/`, el `manifest.json` va al final y se renombra la carpeta. Un snapshot `failed`, `partial` o `cancelled` nunca sustituye a uno `complete` con la misma clave (`PublishOutcome.kept-existing-complete`).
- El primer módulo que escriba en las carpetas nuevas añade `V2_GITIGNORE_LINES` a `.chipchop/.gitignore` igual que hace hoy `ai.ts` con `ai-cache.json`.

### D6. Versionado de esquemas

- `CONTRACTS_VERSION` empezó en `"1.0.0"` (hoy `"1.1.0"`: aislamiento y recursos estáticos de la sesión, sin cambios en lo persistido); todo artefacto persistido lleva `schemaVersion`.
- Un lector acepta la misma MAJOR (`isCompatibleSchemaVersion`). Los esquemas exigen `^1\.\d+\.\d+$`.
- PATCH: documentación o validación más estricta de algo que ya era inválido. MINOR: campos opcionales o valores de enum nuevos que un lector puede ignorar. MAJOR: cambia el significado de datos guardados, el nombre de un campo o el cálculo de un id; requiere un ADR nuevo y migración.
- Tras aprobar esta PR los contratos quedan congelados: solo los cambia el integrador (W0) mediante PR propia; ningún workstream los modifica en su PR.

### D7. Red por defecto denegada y consentimientos separados

- `NetworkPolicy.default` es siempre `deny`. `DEFAULT_NETWORK_POLICY` solo deja pasar los archivos estáticos del origen de la app (documento, scripts, estilos, imágenes, fuentes). Una llamada XHR/fetch sin handler se bloquea como `missing-mock`, otro origen como `egress-denied`, WebSocket/SSE como `unsupported-protocol`. Nunca se reenvía a un backend.
- Tres consentimientos distintos: `ExecutionConsent` (ejecutar install/build/serve, ligado al hash de la receta), `AiConsent` (enviar fragmentos cerrados a un proveedor, con límite de llamadas) y `RecordingConsent` (importar flujos grabados). Ninguno implica a otro.
- Un fallo de build o de mock no lanza IA: produce `RuntimeFailure` o `Unknown` con diagnóstico y opción manual.
- **Aislamiento (1.1.0).** `RuntimeSessionInfo.isolation` dice cómo corrieron los comandos: `isolated`, `unisolated`, `not-needed` (sin comandos) o `pending`. Describe solo la garantía que el proveedor demuestra, nunca una seguridad absoluta. Con el sandbox de W2, `isolated` significa que el checkout del usuario y su `.git` quedan protegidos contra escritura y que build y serve corren sin red. La instalación puede usar la red con consentimiento, y no es un sandbox para código no confiable: no garantiza que nada se escriba fuera del worktree. La interfaz lo muestra así, separando instalación de ejecución. Si falta (proveedores anteriores a 1.1.0), se trata como no aislada; una sesión `unisolated` nunca se presenta como aislada. Donde el sistema no puede aislar, ejecutar exige un cuarto consentimiento, `UnisolatedConsent` (`scope: "run-unisolated"`, ligado al mismo `recipeHash`), que llega en `RuntimeRequest.unisolatedConsent`. Sin él, el fallo es `isolation-unavailable`, distinto de `consent-missing` (falta el permiso de ejecutar).
- **Recursos estáticos (1.1.0).** `RuntimeSession.staticFiles(candidates?)` devuelve rutas URL exactas que la sesión sirve, para la política de red del navegador. Con `serve: static`, la lista completa. Con `serve: command`, solo las candidatas confirmadas como archivos de la revisión servidos por ese servidor, y `undefined` sin candidatas (entonces no se permite nada más). Nunca patrones ni extensiones. W4 y W7 usan este método del contrato, no los de una clase concreta.

### D8. IA acotada

- `AnalyzeOutput.stats.aiCalls` tiene tipo literal `0`: el análisis estático no puede llamar a la IA.
- Una `Unknown` se intenta de nuevo solo con evidencia nueva (otro `contextHash`) o autorización explícita (`mayAttempt`).
- `ResolutionTask` lleva fragmentos de texto cerrados y el esquema esperado; el resolvedor no tiene acceso al repositorio, terminal ni escritura. `DEFAULT_RESOLUTION_BUDGET`: 1 llamada, 1 reparación, 2 minutos.
- `ResolverCapabilities.enforcesHardBudget = false` obliga a la interfaz a avisar antes de usarlo; no se promete un tope económico que el CLI no garantiza.

### D9. Ausencias y comparabilidad

- Un estado de base es `removed` solo si se verificó en base y head verificó su ruta (o su padre) sin bloqueos. Si no, va a `notObserved` o `blocked`. Un timeout, un login o un mock que falta nunca cuentan como retirada.
- Los píxeles solo se comparan cuando el entorno de captura coincide; si no, el informe es `comparable: false` con `nonComparable[]` y los pares quedan `incomparable`.
- Estas reglas están codificadas en `comparatorConformance` y la referencia `IdOnlyComparator`.

### D10. Métricas sin inventar

Cada número es una `Measurement`: `measured` (con unidad y fuente), `not-reported` (la fuente existe pero no lo da, p. ej. Codex no informa coste) o `not-measured`. `createMetricsRecorder` mide fases con `performance.now`; `usageFromLegacy` traduce el `AiUsage` actual sin rellenar con ceros lo que el CLI no informó. Ver [baseline](../reorientation/BASELINE.md).

### D11. Activación del flujo nuevo, compatibilidad y vuelta atrás

- Bandera: `engine: legacy | v2` en `config.yaml` (nuevo campo opcional, aditivo) y variable `CHIPCHOP_ENGINE`, que tiene prioridad. Por defecto y ante cualquier valor desconocido: `legacy` (`resolveEngineMode`).
- El pipeline legacy no se toca en W0. W7 enruta los comandos nuevos (`analyze`, `demo`, `discover`, `snapshot`, `compare`) solo con `v2`; los comandos actuales siguen igual.
- Vuelta atrás: quitar el campo o poner `CHIPCHOP_ENGINE=legacy`. Las carpetas v2 se pueden borrar sin afectar al legacy (no comparten archivos).
- El legacy se retira solo cuando W8 confirme que el sustituto pasa las mismas pruebas de regresión (sección 7 del plan).

## 3. Consecuencias

- Cada workstream puede empezar ya contra fixtures y dobles sin esperar a los demás.
- El tamaño del cambio es pequeño y no altera el comportamiento actual: sin dependencias nuevas, sin cambios en CLI, UI ni pipeline.
- Coste: mantener en paralelo tipos y esquemas. Se mitiga con la prueba de fixtures contra esquemas y con el freeze.
- Riesgo: algún contrato necesitará campos nuevos al implementarse. Se añaden como MINOR (opcionales) por PR del integrador.

## 4. Decisiones pendientes

Ver [WORKSTREAMS.md §6](../reorientation/WORKSTREAMS.md#6-decisiones-pendientes).
